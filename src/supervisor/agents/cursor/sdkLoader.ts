import { pathToFileURL } from "node:url";
import {
  cursorSdkVersionIncompatibleMessage,
  CURSOR_SDK_SUPPORTED_RANGE,
} from "@/shared/agents/cursorSdkPackage";
import {
  discoverCursorSdkPackage,
  resolveCursorSdkPackageEntry,
  resolveCursorSdkPlatformHelper,
  type CursorSdkLoaderDependencies,
  type CursorSdkLoadOptions,
  type DiscoveredCursorSdkPackage,
} from "./sdkPackageDiscovery";
import {
  classifyCursorSdkRuntimeError,
  cursorSdkFailure,
  cursorSdkPlatformPackageName,
  isSupportedCursorSdkNodeVersion,
  isSupportedCursorSdkVersion,
  resolveCursorSdkAuthSource,
  safeCursorSdkErrorSummary,
  validateCursorSdkModule,
  type CursorSdkLoadResult,
} from "./sdkLoaderSupport";

export type { CursorSdkModule } from "./sdkLoaderSupport";

export async function loadCursorSdk(
  options: CursorSdkLoadOptions = {},
  dependencies: CursorSdkLoaderDependencies = {},
): Promise<CursorSdkLoadResult> {
  const environment = options.environment ?? { kind: "native" };
  if (environment.kind === "wsl") {
    return cursorSdkFailure(
      "cross_environment_unsupported",
      "The Grok Build SDK must run inside the target WSL distribution; it cannot be imported into the Windows supervisor process.",
      true,
      { distro: environment.distro },
    );
  }

  const nodeVersion = options.nodeVersion ?? process.versions.node;
  if (!isSupportedCursorSdkNodeVersion(nodeVersion)) {
    return cursorSdkFailure(
      "node_incompatible",
      "The Grok Build SDK requires Node.js 22.13 or later.",
      true,
      {
        detectedVersion: nodeVersion,
        minimumVersion: "22.13.0",
      },
    );
  }

  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const platformHelperName = cursorSdkPlatformPackageName(platform, arch);
  if (!platformHelperName) {
    return cursorSdkFailure(
      "platform_unsupported",
      `The Grok Build SDK does not publish a platform helper for ${platform}-${arch}.`,
      false,
      { platform, arch },
    );
  }

  const discovery = await discoverCursorSdkPackage(options, dependencies);
  if ("diagnostic" in discovery) return { ok: false, diagnostic: discovery.diagnostic };

  const primary = await loadDiscoveredCursorSdk(
    discovery,
    options,
    dependencies,
    platformHelperName,
  );
  if (primary.ok || primary.diagnostic.code === "auth_missing") return primary;

  // Under `pinFallbackOnly`, a broken or incompatible active global copy must
  // not hide a still-valid recorded installation in a different prefix.
  if (
    options.pinFallbackOnly &&
    options.pinnedRoot &&
    !options.configuredPath &&
    options.includeGlobal !== false
  ) {
    const pinnedDiscovery = await discoverCursorSdkPackage(
      {
        ...options,
        pinFallbackOnly: false,
      },
      {
        ...dependencies,
        resolvePackageManagerRoots: async () => [],
      },
    );
    if (
      !("diagnostic" in pinnedDiscovery) &&
      pinnedDiscovery.packageRoot !== discovery.packageRoot
    ) {
      const fallback = await loadDiscoveredCursorSdk(
        pinnedDiscovery,
        options,
        dependencies,
        platformHelperName,
      );
      if (fallback.ok || fallback.diagnostic.code === "auth_missing") return fallback;
    }
  }

  return primary;
}

async function loadDiscoveredCursorSdk(
  pkg: DiscoveredCursorSdkPackage,
  options: CursorSdkLoadOptions,
  dependencies: CursorSdkLoaderDependencies,
  platformHelperName: string,
): Promise<CursorSdkLoadResult> {
  if (!isSupportedCursorSdkVersion(pkg.version)) {
    return cursorSdkFailure(
      "version_incompatible",
      cursorSdkVersionIncompatibleMessage(pkg.version),
      true,
      {
        detectedVersion: pkg.version,
        supportedRange: CURSOR_SDK_SUPPORTED_RANGE,
      },
    );
  }

  const entry = await resolveCursorSdkPackageEntry(pkg);
  if ("diagnostic" in entry) return { ok: false, diagnostic: entry.diagnostic };

  const helper = await resolveCursorSdkPlatformHelper(pkg, platformHelperName);
  if ("diagnostic" in helper) return { ok: false, diagnostic: helper.diagnostic };

  let imported: unknown;
  try {
    imported = await (dependencies.importModule ?? importExternalModule)(
      pathToFileURL(entry.entryPath).href,
    );
  } catch (error) {
    const classified = classifyCursorSdkRuntimeError(error);
    if (classified?.code === "platform_helper_missing") {
      return { ok: false, diagnostic: classified };
    }
    return cursorSdkFailure(
      "module_load_failed",
      "The installed Grok Build SDK could not be imported.",
      true,
      {
        reason: safeCursorSdkErrorSummary(error),
        entryPath: entry.entryPath,
      },
    );
  }

  const validatedModule = validateCursorSdkModule(imported);
  if (!validatedModule.ok) {
    return cursorSdkFailure(
      "module_api_incompatible",
      "The installed package does not expose the expected public Grok Build SDK API.",
      true,
      { missingExports: validatedModule.missing },
    );
  }

  const env = options.env ?? process.env;
  const authSource = resolveCursorSdkAuthSource(options.apiKey, env);
  if (!authSource) {
    return cursorSdkFailure(
      "auth_missing",
      "The Grok Build SDK requires an API key. Configure it in Poracode or set CURSOR_API_KEY.",
      true,
      {
        environmentVariable: "CURSOR_API_KEY",
        packageRoot: pkg.packageRoot,
        sdkVersion: pkg.version,
        source: pkg.source,
      },
    );
  }

  return {
    ok: true,
    value: {
      module: validatedModule.module,
      packageRoot: pkg.packageRoot,
      packageJsonPath: pkg.packageJsonPath,
      entryPath: entry.entryPath,
      version: pkg.version,
      source: pkg.source,
      platformHelper: helper,
      authSource,
    },
  };
}

async function importExternalModule(specifier: string): Promise<unknown> {
  return import(specifier);
}
