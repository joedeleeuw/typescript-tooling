import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(join(tmpdir(), "typescript-tooling-consumer-"));
const receipt = [];
console.log(`Packed consumer directory: ${scratch}`);

function run(cwd, command, args, expected = 0, diagnostic, tsgolintPath) {
  const environment = {
    ...process.env,
    NODE_ENV: "development",
    PATH: `${dirname(process.execPath)}:${process.env.PATH}`,
  };
  delete environment.OXLINT_TSGOLINT_PATH;
  if (tsgolintPath !== undefined) {
    environment.OXLINT_TSGOLINT_PATH = tsgolintPath;
  }
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: environment,
    maxBuffer: 16 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  console.log(`${cwd}: ${command} ${args.join(" ")} => ${result.status}`);
  if (
    result.error ||
    result.status !== expected ||
    (diagnostic && !output.includes(diagnostic))
  ) {
    throw new Error(
      `${command} ${args.join(" ")} expected ${expected}, received ${result.status}\n${output}`,
      { cause: result.error }
    );
  }
  receipt.push({
    cwd,
    command: [command, ...args],
    exitCode: result.status,
    diagnostic,
    output,
  });
  return output;
}

function put(cwd, name, text) {
  const target = join(cwd, name);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
}

run(root, "pnpm", ["pack", "--pack-destination", scratch]);
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const tarball = join(
  scratch,
  `${manifest.name.replace(/^@/, "").replace("/", "-")}-${manifest.version}.tgz`
);

for (const engine of [manifest.devDependencies.oxlint, "1.78.0"]) {
  for (const tier of ["syntax-only", "full"]) {
    const consumer = join(scratch, `${engine}-${tier}`);
    mkdirSync(consumer);
    const dependencies = {
      "@joedeleeuw/typescript-tooling": `file:${tarball}`,
      "@typescript/native": manifest.devDependencies["@typescript/native"],
      eslint: manifest.devDependencies.eslint,
      oxlint: engine,
      typescript: manifest.devDependencies.typescript,
      prettier: manifest.devDependencies.prettier,
      "dependency-cruiser": manifest.devDependencies["dependency-cruiser"],
      "@types/node": manifest.devDependencies["@types/node"],
      ...(tier === "full"
        ? { "oxlint-tsgolint": manifest.devDependencies["oxlint-tsgolint"] }
        : {}),
    };
    put(
      consumer,
      "package.json",
      JSON.stringify(
        {
          name: `packed-${tier}`,
          private: true,
          type: "module",
          devDependencies: dependencies,
        },
        null,
        2
      )
    );
    put(
      consumer,
      "pnpm-workspace.yaml",
      "packages:\n  - .\n  - packages/*\n\nallowBuilds: {}\n"
    );
    run(consumer, "pnpm", ["install", "--config.auto-install-peers=false"]);
    put(
      consumer,
      "tsconfig.json",
      JSON.stringify(
        {
          extends: "@joedeleeuw/typescript-tooling/tsconfig/base.json",
          compilerOptions: { noEmit: true, lib: ["ES2022"], types: ["node"] },
          include: ["src/**/*.ts"],
        },
        null,
        2
      )
    );
    put(
      consumer,
      "oxlint.config.ts",
      'import { createConfig } from "@joedeleeuw/typescript-tooling/oxlint";\nexport default createConfig({repoRoot: import.meta.dirname});\n'
    );
    put(
      consumer,
      "eslint.config.mjs",
      'import { createConfig } from "@joedeleeuw/typescript-tooling/eslint";\nexport default createConfig({tsconfigRootDir: import.meta.dirname, playwrightFiles: ["src/e2e/**/*.ts"]});\n'
    );
    put(
      consumer,
      "prettier.config.mjs",
      'import config from "@joedeleeuw/typescript-tooling/prettier";\nexport default config;\n'
    );
    put(
      consumer,
      ".dependency-cruiser.cjs",
      'const {createConfig} = require("@joedeleeuw/typescript-tooling/dependency-cruiser");\nmodule.exports = createConfig();\n'
    );
    put(
      consumer,
      "src/valid.ts",
      "export const greeting = (name: string) => `Hello, ${name}.`;\n"
    );
    run(consumer, "node", [
      "--input-type=module",
      "--eval",
      `import {typescriptBaselineTier} from '@joedeleeuw/typescript-tooling/oxlint'; if(typescriptBaselineTier(process.cwd()) !== '${tier}') throw new Error('wrong tier'); console.log('${tier}');`,
    ]);
    if (tier === "full") {
      const workspacePackage = join(consumer, "packages/type-aware-app");
      put(
        workspacePackage,
        "package.json",
        JSON.stringify({
          name: "packed-type-aware-app",
          private: true,
          type: "module",
        })
      );
      put(
        workspacePackage,
        "oxlint.config.ts",
        'import { createConfig } from "@joedeleeuw/typescript-tooling/oxlint";\nexport default createConfig({repoRoot: import.meta.dirname});\n'
      );
      put(
        workspacePackage,
        "tsconfig.json",
        JSON.stringify({
          extends: "@joedeleeuw/typescript-tooling/tsconfig/base.json",
          compilerOptions: { noEmit: true, lib: ["ES2022"] },
          include: ["src/**/*.ts"],
        })
      );
      put(
        workspacePackage,
        "src/typed.ts",
        'export const parsed: string = JSON.parse("42");\n'
      );
      run(workspacePackage, "node", [
        "--input-type=module",
        "--eval",
        "import {typescriptBaselineTier} from '@joedeleeuw/typescript-tooling/oxlint'; if(typescriptBaselineTier(process.cwd()) !== 'full') throw new Error('hoisted tsgolint not detected');",
      ]);
      run(
        workspacePackage,
        join(consumer, "node_modules/.bin/oxlint"),
        ["src/typed.ts"],
        1,
        "no-unsafe-assignment"
      );

      const packageWithoutBin = join(scratch, `${engine}-package-without-bin`);
      put(
        packageWithoutBin,
        "node_modules/oxlint-tsgolint/package.json",
        JSON.stringify({
          name: "oxlint-tsgolint",
          version: "0.0.0",
          bin: { tsgolint: "bin/tsgolint.js" },
        })
      );
      put(
        packageWithoutBin,
        "node_modules/oxlint-tsgolint/bin/tsgolint.js",
        "#!/usr/bin/env node\n"
      );
      run(consumer, "node", [
        "--input-type=module",
        "--eval",
        `import {typescriptBaselineTier} from '@joedeleeuw/typescript-tooling/oxlint'; if(typescriptBaselineTier(${JSON.stringify(packageWithoutBin)}) !== 'syntax-only') throw new Error('package metadata without an executable accepted');`,
      ]);

      const environmentOnly = join(scratch, `${engine}-environment-only`);
      mkdirSync(environmentOnly);
      const tsgolintPath = join(consumer, "node_modules/.bin/tsgolint");
      run(
        consumer,
        "node",
        [
          "--input-type=module",
          "--eval",
          `import {createConfig,typescriptBaselineTier} from '@joedeleeuw/typescript-tooling/oxlint'; if(typescriptBaselineTier(${JSON.stringify(environmentOnly)}) !== 'full') throw new Error('tsgolint override not detected'); createConfig({repoRoot: ${JSON.stringify(environmentOnly)}, typeAware: true});`,
        ],
        0,
        undefined,
        tsgolintPath
      );
      const missingTsgolint = join(environmentOnly, "missing-tsgolint");
      run(
        consumer,
        "node",
        [
          "--input-type=module",
          "--eval",
          `import {typescriptBaselineTier} from '@joedeleeuw/typescript-tooling/oxlint'; let rejection; try { typescriptBaselineTier(${JSON.stringify(environmentOnly)}); } catch (error) { rejection = error; } if (!(rejection instanceof Error) || !rejection.message.includes('OXLINT_TSGOLINT_PATH') || !rejection.message.includes(${JSON.stringify(missingTsgolint)})) throw new Error('invalid override did not fail descriptively', {cause: rejection});`,
        ],
        0,
        undefined,
        missingTsgolint
      );
    }
    run(consumer, "pnpm", ["exec", "tsc", "--noEmit"]);
    put(
      consumer,
      "native.mts",
      'import {createConfig as graph} from "@joedeleeuw/typescript-tooling/dependency-cruiser";\nimport {complexityRules,typescriptSyntaxRules,createConfig as oxlint} from "@joedeleeuw/typescript-tooling/oxlint";\nimport {createConfig as eslint} from "@joedeleeuw/typescript-tooling/eslint";\nimport prettier from "@joedeleeuw/typescript-tooling/prettier";\nimport {defineConfig} from "oxlint";\ndefineConfig({rules:{...complexityRules,...typescriptSyntaxRules}});\nconst cap:25=complexityRules.complexity[1].max;\ngraph({cycleSeverity:"warn"});oxlint({enforceNoDerivedStateEffects:true,enforceNoPropertyDefaultFallbacks:true,propertyDefaultAllowedFiles:["src/allowed-fallback.ts"]});eslint();console.log(cap,prettier);\n'
    );
    put(
      consumer,
      "native.cts",
      'import {createConfig} from "@joedeleeuw/typescript-tooling/dependency-cruiser";\ncreateConfig({cycleSeverity:"error"});\n'
    );
    for (const mode of ["NodeNext", "Node18"]) {
      run(consumer, "pnpm", [
        "exec",
        "tsc",
        "--noEmit",
        "--ignoreConfig",
        "--skipLibCheck",
        "false",
        "--module",
        mode,
        "--target",
        "ES2022",
        "--strict",
        "--types",
        "node",
        "native.mts",
        "native.cts",
      ]);
    }
    run(consumer, "node", [
      "--input-type=module",
      "--eval",
      'import {createAdoptionOxlintConfig} from "@joedeleeuw/typescript-tooling/oxlint";for(const presets of [[],["missing"]]){let rejected=false;try{createAdoptionOxlintConfig({presets});}catch(error){rejected=error instanceof TypeError;}if(!rejected)throw new Error("invalid adoption selection accepted");}',
    ]);
    run(consumer, "pnpm", ["exec", "oxlint", "src/valid.ts"]);
    run(consumer, "pnpm", [
      "exec",
      "eslint",
      "src/valid.ts",
      "--max-warnings=0",
    ]);
    run(consumer, "pnpm", ["exec", "prettier", "--check", "src/valid.ts"]);
    put(
      consumer,
      "src/fallback.ts",
      'export function state(record: { state?: string }) { return record.state ?? "unknown"; }\n'
    );
    run(consumer, "pnpm", ["exec", "oxlint", "src/fallback.ts"]);
    put(
      consumer,
      "oxlint.config.ts",
      'import { createConfig } from "@joedeleeuw/typescript-tooling/oxlint";\nexport default createConfig({repoRoot: import.meta.dirname, enforceNoPropertyDefaultFallbacks: true, propertyDefaultAllowedFiles: ["src/allowed-fallback.ts"]});\n'
    );
    run(
      consumer,
      "pnpm",
      ["exec", "oxlint", "src/fallback.ts"],
      1,
      "no-property-default-fallbacks"
    );
    put(
      consumer,
      "src/allowed-fallback.ts",
      "export function count(record: { count?: number }) { return record.count ?? 0; }\n"
    );
    run(consumer, "pnpm", ["exec", "oxlint", "src/allowed-fallback.ts"]);
    put(
      consumer,
      "nested/oxlint.config.ts",
      'import { resolve } from "node:path";\nimport { createConfig } from "@joedeleeuw/typescript-tooling/oxlint";\nexport default createConfig({repoRoot: resolve(import.meta.dirname, ".."), enforceNoPropertyDefaultFallbacks: true, propertyDefaultAllowedFiles: ["src/allowed-fallback.ts"]});\n'
    );
    run(consumer, "pnpm", [
      "exec",
      "oxlint",
      "src/allowed-fallback.ts",
      "--config",
      "nested/oxlint.config.ts",
    ]);
    put(
      consumer,
      "src/switch.ts",
      'export function classify(kind: string) { if (kind === "ready") return 1; else if (kind === "pending") return 2; else if (kind === "paused") return 3; else if (kind === "failed") return 4; return 0; }\n'
    );
    run(
      consumer,
      "pnpm",
      ["exec", "oxlint", "src/switch.ts"],
      1,
      "prefer-switch"
    );
    put(
      consumer,
      "oxlint.react.config.ts",
      'import { createConfig } from "@joedeleeuw/typescript-tooling/oxlint";\nexport default createConfig({repoRoot: import.meta.dirname, typeAware: false, enforceNoDerivedStateEffects: true});\n'
    );
    put(
      consumer,
      "src/greeting.tsx",
      'import { useEffect, useState } from "react";\nexport function Greeting({ firstName, lastName }) {\n  const [fullName, setFullName] = useState("");\n  useEffect(() => {\n    setFullName(`${firstName} ${lastName}`);\n  }, [firstName, lastName]);\n  return <p>{fullName}</p>;\n}\n'
    );
    run(
      consumer,
      "pnpm",
      [
        "exec",
        "oxlint",
        "src/greeting.tsx",
        "--config",
        "oxlint.react.config.ts",
      ],
      1,
      "no-deriving-state-in-effects"
    );
    put(
      consumer,
      "src/clean-effect.tsx",
      'import { useEffect, useState } from "react";\nexport function Counter() {\n  const [count] = useState(0);\n  useEffect(() => {\n    console.log(count);\n  }, [count]);\n  return <p>{count}</p>;\n}\n'
    );
    run(consumer, "pnpm", [
      "exec",
      "oxlint",
      "src/clean-effect.tsx",
      "--config",
      "oxlint.react.config.ts",
    ]);
    put(
      consumer,
      "src/syntax.ts",
      "export function identity(value: any) { return value; }\n"
    );
    run(
      consumer,
      "pnpm",
      ["exec", "oxlint", "src/syntax.ts"],
      1,
      "no-explicit-any"
    );
    run(
      consumer,
      "pnpm",
      ["exec", "eslint", "src/syntax.ts", "--max-warnings=0"],
      1,
      "@typescript-eslint/no-explicit-any"
    );
    put(
      consumer,
      "src/nested.ts",
      'export const sign = (count: number) => (count > 0 ? "up" : count < 0 ? "down" : "flat");\n'
    );
    run(
      consumer,
      "pnpm",
      ["exec", "oxlint", "src/nested.ts"],
      1,
      "no-nested-ternary"
    );
    put(
      consumer,
      "src/params.ts",
      "export const five = (a: number, b: number, c: number, d: number, e: number) => a + b + c + d + e;\nexport const six = (a: number, b: number, c: number, d: number, e: number, f: number) => a + b + c + d + e + f;\n"
    );
    run(
      consumer,
      "pnpm",
      ["exec", "oxlint", "src/params.ts"],
      1,
      "has too many parameters (6). Maximum allowed is 5"
    );
    put(
      consumer,
      "src/typed.ts",
      'export const parsed: string = JSON.parse("42");\n'
    );
    run(
      consumer,
      "pnpm",
      ["exec", "oxlint", "src/typed.ts"],
      tier === "full" ? 1 : 0,
      tier === "full" ? "no-unsafe-assignment" : undefined
    );
    put(
      consumer,
      "src/floating.ts",
      "export function trigger(work: () => Promise<number>) { work(); }\n"
    );
    run(
      consumer,
      "pnpm",
      ["exec", "oxlint", "src/floating.ts"],
      tier === "full" ? 1 : 0,
      tier === "full" ? "no-floating-promises" : undefined
    );
    put(
      consumer,
      "src/await-sync.ts",
      "export async function compute() { return await 42; }\n"
    );
    run(
      consumer,
      "pnpm",
      ["exec", "oxlint", "src/await-sync.ts"],
      tier === "full" ? 1 : 0,
      tier === "full" ? "await-thenable" : undefined
    );
    put(
      consumer,
      "src/inexhaustive.ts",
      'type Mode = "read" | "write";\nexport function describeMode(mode: Mode): number {\n  switch (mode) {\n    case "read":\n      return 1;\n  }\n  return 0;\n}\n'
    );
    run(
      consumer,
      "pnpm",
      ["exec", "oxlint", "src/inexhaustive.ts"],
      tier === "full" ? 1 : 0,
      tier === "full" ? "switch-exhaustiveness-check" : undefined
    );
    put(consumer, "src/enum.ts", "export enum State { Ready }\n");
    run(
      consumer,
      "pnpm",
      ["exec", "eslint", "src/enum.ts"],
      1,
      "no-restricted-syntax"
    );
    put(
      consumer,
      "src/forward-ref.ts",
      "declare function forwardRef(value: unknown): unknown;\nexport const component = forwardRef({});\n"
    );
    run(
      consumer,
      "pnpm",
      ["exec", "eslint", "src/forward-ref.ts"],
      1,
      "forwardRef is deprecated"
    );
    put(
      consumer,
      "src/sql.ts",
      'const id = "one";\nexport const query = `SELECT * FROM users WHERE id = ${id}`;\n'
    );
    run(
      consumer,
      "pnpm",
      ["exec", "eslint", "src/sql.ts"],
      1,
      "sql-template/no-unsafe-query"
    );
    const namedBinding =
      'declare const name: string;\ndeclare function executeQuery(sql: string): string;\nexport const pick = { accessibilityLabel: `Select ${name}` };\nexport const composed = { accessibilityLabel: [`Select ${name}`, name].filter(Boolean).join(", ") };\nexport const query = { text: `SELECT ${name} FROM users` };\nexport const executed = { accessibilityLabel: [`SELECT * FROM users WHERE id = ${name}`].map(executeQuery).join(", ") };\n';
    put(consumer, "src/sql-binding.ts", namedBinding);
    run(
      consumer,
      "pnpm",
      [
        "exec",
        "eslint",
        "--rule",
        'sql-template/no-unsafe-query: [error, { nonQueryBindings: ["accessibilityLabel"] }]',
        "src/sql-binding.ts",
      ],
      1,
      "2 problems"
    );
    const networkIdle =
      'declare const page: { goto(url: string, options: { waitUntil: string }): Promise<void> };\nexport async function open() { await page.goto("/", { waitUntil: "networkidle" }); }\n';
    put(consumer, "src/e2e/idle.ts", networkIdle);
    run(
      consumer,
      "pnpm",
      ["exec", "eslint", "src/e2e/idle.ts"],
      1,
      "playwright/no-networkidle"
    );
    put(consumer, "src/idle.ts", networkIdle);
    run(consumer, "pnpm", [
      "exec",
      "eslint",
      "src/idle.ts",
      "--max-warnings=0",
    ]);
    run(consumer, "node", [
      "--input-type=module",
      "-e",
      'import {createConfig} from "@joedeleeuw/typescript-tooling/eslint";for(const playwrightFiles of [["../outside/**/*.ts"],["C:/outside/**/*.ts"],["\\\\\\\\host\\\\share\\\\*.ts"],["/abs/*.ts"],[""],{},false]){let rejected=false;try{createConfig({playwrightFiles});}catch(error){rejected=error instanceof TypeError;}if(!rejected)throw new Error(`invalid playwrightFiles accepted: ${JSON.stringify(playwrightFiles)}`);}',
    ]);
    put(consumer, "src/strict.ts", "export const value: string = undefined;\n");
    run(
      consumer,
      "pnpm",
      ["exec", "tsc", "--noEmit"],
      2,
      "Type 'undefined' is not assignable to type 'string'"
    );
    put(
      consumer,
      "packages/domain/src/index.ts",
      'export const label = "ready";\n'
    );
    put(
      consumer,
      "apps/web/src/index.ts",
      'import { label } from "../../../packages/domain/src/index.ts";\nexport { label };\n'
    );
    run(consumer, "pnpm", [
      "exec",
      "depcruise",
      "--config",
      ".dependency-cruiser.cjs",
      "apps",
      "packages",
    ]);
    put(
      consumer,
      "packages/domain/tests/private.ts",
      'export const secret = "test-only";\n'
    );
    put(
      consumer,
      "packages/domain/tests/own.ts",
      'export {secret} from "./private.ts";\n'
    );
    run(consumer, "pnpm", [
      "exec",
      "depcruise",
      "--config",
      ".dependency-cruiser.cjs",
      "apps",
      "packages",
    ]);
    put(
      consumer,
      "apps/web/tests/foreign.ts",
      'export {secret} from "../../../packages/domain/tests/private.ts";\n'
    );
    run(
      consumer,
      "pnpm",
      [
        "exec",
        "depcruise",
        "--config",
        ".dependency-cruiser.cjs",
        "apps",
        "packages",
      ],
      1,
      "other-package-tests-are-private"
    );
    put(
      consumer,
      "apps/web/tests/foreign.ts",
      'export const label = "clean";\n'
    );
    put(
      consumer,
      "apps/web/src/private.ts",
      'export { secret } from "../../../packages/domain/tests/private.ts";\n'
    );
    run(
      consumer,
      "pnpm",
      [
        "exec",
        "depcruise",
        "--config",
        ".dependency-cruiser.cjs",
        "apps",
        "packages",
      ],
      1,
      "tests-folder-is-private"
    );
    put(
      consumer,
      "cycles/a.ts",
      'export { b } from "./b.ts";\nexport const a = 1;\n'
    );
    put(
      consumer,
      "cycles/b.ts",
      'export { a } from "./a.ts";\nexport const b = 2;\n'
    );
    run(
      consumer,
      "pnpm",
      ["exec", "depcruise", "--config", ".dependency-cruiser.cjs", "cycles"],
      1,
      "no-circular"
    );
    put(consumer, "bad-format.ts", "export const value='value'\n");
    run(
      consumer,
      "pnpm",
      ["exec", "prettier", "--check", "bad-format.ts"],
      1,
      "Code style issues"
    );
  }
}

const reports = join(root, "reports");
mkdirSync(reports, { recursive: true });
writeFileSync(
  join(reports, "packed-consumer.json"),
  JSON.stringify({ receipt }, null, 2)
);
rmSync(scratch, { recursive: true, force: true });
console.log(
  `Packed consumer acceptance passed; ${receipt.length} commands. Receipt: ${join(reports, "packed-consumer.json")}`
);
