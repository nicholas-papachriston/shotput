import { realpath } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { ShotputConfig } from "./config";

export class SecurityError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SecurityError";
	}
}

const resolvedAllowedPathsCache = new WeakMap<ShotputConfig, string[]>();
const allowedDomainsRegexCache = new WeakMap<ShotputConfig, RegExp[]>();

function getResolvedAllowedPaths(config: ShotputConfig): string[] {
	let resolved = resolvedAllowedPathsCache.get(config);
	if (!resolved) {
		resolved = config.allowedBasePaths.map((p) => resolve(p));
		resolvedAllowedPathsCache.set(config, resolved);
	}
	return resolved;
}

function getAllowedDomainsRegexes(config: ShotputConfig): RegExp[] {
	let regexes = allowedDomainsRegexCache.get(config);
	if (!regexes) {
		regexes = config.allowedDomains.map((domain) => {
			const regexPattern = domain.startsWith(".")
				? `^https?://[^/]+\\${domain}(/.*)?$`
				: `^https?://${domain.replace(/\./g, "\\.")}(?:/.*)?$`;
			return new RegExp(regexPattern);
		});
		allowedDomainsRegexCache.set(config, regexes);
	}
	return regexes;
}

/**
 * Validates that a file path is within the allowed base paths.
 */
export const validatePath = (
	config: ShotputConfig,
	filePath: string,
	basePath?: string,
): string => {
	const resolvedPath = isAbsolute(filePath)
		? resolve(filePath)
		: resolve(basePath || process.cwd(), filePath);

	const resolvedAllowed = getResolvedAllowedPaths(config);
	const isAllowed = resolvedAllowed.some((allowedPath) =>
		resolvedPath.startsWith(allowedPath),
	);

	if (!isAllowed) {
		throw new SecurityError(
			`Path traversal detected: ${filePath} resolves to ${resolvedPath}, which is outside allowed paths`,
		);
	}

	// Check for dangerous path patterns
	if (filePath.includes("..") || filePath.includes("~")) {
		throw new SecurityError(
			`Potentially dangerous path pattern detected: ${filePath}`,
		);
	}

	return resolvedPath;
};

function isWithinDir(target: string, dir: string): boolean {
	if (target === dir) return true;
	const prefix = dir.endsWith(sep) ? dir : `${dir}${sep}`;
	return target.startsWith(prefix);
}

/**
 * Validates an include path against `config.allowedBasePaths` after resolving
 * symbolic links via `realpath`. Preserves `join(basePath, filePath)` semantics
 * so leading slashes resolve relative to `basePath` and `..` segments that stay
 * within `allowedBasePaths` remain valid.
 */
export const validateRealPath = async (
	config: ShotputConfig,
	filePath: string,
	basePath?: string,
): Promise<string> => {
	const base = basePath || process.cwd();
	const candidate = resolve(join(base, filePath));
	const allowedLexical = getResolvedAllowedPaths(config);
	const allowedReal = await Promise.all(
		allowedLexical.map(async (p) => {
			try {
				return await realpath(p);
			} catch {
				return p;
			}
		}),
	);

	let realTarget: string;
	try {
		realTarget = await realpath(candidate);
	} catch (error) {
		const realBase = await realpath(base).catch(() => resolve(base));
		const fallbackResolved = resolve(join(realBase, filePath));
		const withinAllowed = allowedReal.some((allowed) =>
			isWithinDir(fallbackResolved, allowed),
		);
		if (!withinAllowed) {
			throw new SecurityError(
				`Path traversal detected: ${filePath} resolves to ${fallbackResolved}, which is outside allowed paths`,
			);
		}
		throw error;
	}

	const withinAllowed = allowedReal.some((allowed) =>
		isWithinDir(realTarget, allowed),
	);
	if (!withinAllowed) {
		throw new SecurityError(
			`Path traversal detected: ${filePath} resolves to ${realTarget}, which is outside allowed paths`,
		);
	}
	return realTarget;
};

/**
 * Checks if a hostname or IP address belongs to a private or loopback network.
 */
export const isPrivateNetwork = (hostname: string): boolean => {
	const host = hostname
		.replace(/^\[|\]$/g, "")
		.replace(/\.+$/, "")
		.toLowerCase();

	// Check for localhost and loopback
	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host === "0.0.0.0" ||
		host === "::1" ||
		host === "::"
	) {
		return true;
	}

	// Check for private/loopback/link-local IP ranges
	const privateRanges = [
		/^127\./,
		/^0\./,
		/^10\./,
		/^172\.(1[6-9]|2[0-9]|3[0-1])\./,
		/^192\.168\./,
		/^169\.254\./, // link-local
		/^::ffff:127\./, // IPv4-mapped loopback
		/^::ffff:10\./,
		/^::ffff:192\.168\./,
		/^::ffff:169\.254\./,
		/^::ffff:172\.(1[6-9]|2[0-9]|3[0-1])\./,
		/^f[cd][0-9a-f]{0,2}:/, // IPv6 unique local (fc00::/7)
		/^fe[89ab][0-9a-f]:/, // IPv6 link-local (fe80::/10)
	];

	return privateRanges.some((range) => range.test(host));
};

/**
 * Validates a URL against allowed domains and security policies.
 */
export const validateUrl = (config: ShotputConfig, url: string): void => {
	if (!config.allowHttp) {
		throw new SecurityError(`HTTP requests are disabled. URL: ${url}`);
	}

	try {
		const parsedUrl = new URL(url);

		if (!["http:", "https:"].includes(parsedUrl.protocol)) {
			throw new SecurityError(
				`Only HTTP/HTTPS protocols are allowed. Got: ${parsedUrl.protocol}`,
			);
		}

		// Block private/local network ranges
		const hostname = parsedUrl.hostname;
		if (isPrivateNetwork(hostname)) {
			throw new SecurityError(
				`Access to private networks is not allowed: ${hostname}`,
			);
		}

		// Check against allowed domains if specified
		if (config.allowedDomains.length > 0) {
			const allowedRegexes = getAllowedDomainsRegexes(config);
			const isAllowed = allowedRegexes.some((pattern) => pattern.test(url));
			if (!isAllowed) {
				throw new SecurityError(`Domain not in allowlist: ${hostname}`);
			}
		}
	} catch (error) {
		if (error instanceof SecurityError) {
			throw error;
		}
		throw new SecurityError(`Invalid URL format: ${url}`);
	}
};

/**
 * Validates a function path against security policies.
 */
export const validateFunction = (
	config: ShotputConfig,
	functionPath: string,
): string => {
	if (!config.allowFunctions) {
		throw new SecurityError(
			`Function execution is disabled. Path: ${functionPath}`,
		);
	}

	const resolvedPath = resolve(functionPath);

	if (config.allowedFunctionPaths.length > 0) {
		const isAllowed = config.allowedFunctionPaths.some((allowedPath) =>
			resolvedPath.startsWith(resolve(allowedPath)),
		);
		if (!isAllowed) {
			throw new SecurityError(
				`Function path not in allowlist: ${functionPath}`,
			);
		}
	}

	// Check for dangerous file extensions
	const dangerousExts = [".exe", ".bat", ".cmd", ".sh", ".ps1", ".py"];
	const ext = resolvedPath.split(".").pop()?.toLowerCase();
	if (ext && dangerousExts.includes(`.${ext}`)) {
		throw new SecurityError(`Dangerous file extension not allowed: .${ext}`);
	}

	return resolvedPath;
};

/**
 * Validates an S3 path.
 */
export const validateS3Path = (_config: ShotputConfig, path: string): void => {
	if (!path.startsWith("s3://")) {
		throw new SecurityError(`Invalid S3 path format: ${path}`);
	}

	const match = path.match(/^s3:\/\/([^\/]+)\/?(.*)?$/);
	if (!match) {
		throw new SecurityError(`Malformed S3 path: ${path}`);
	}

	const [, bucket, key] = match;

	// Check if it's a directory bucket (format: bucket-name--azid--x-s3)
	const isDirectoryBucket = /^[a-z0-9][a-z0-9-]*--[a-z0-9]+-az\d+--x-s3$/.test(
		bucket,
	);

	if (isDirectoryBucket) {
		// Directory buckets can be up to 255 characters
		if (!bucket || bucket.length < 3 || bucket.length > 255) {
			throw new SecurityError(
				`Invalid S3 directory bucket name length: ${bucket}`,
			);
		}
	} else {
		// Standard bucket name validation (3-63 characters)
		if (!bucket || bucket.length < 3 || bucket.length > 63) {
			throw new SecurityError(`Invalid S3 bucket name: ${bucket}`);
		}

		// Standard buckets should only contain lowercase alphanumeric and hyphens
		if (!/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(bucket)) {
			throw new SecurityError(`Invalid S3 bucket name format: ${bucket}`);
		}
	}

	// Check for dangerous S3 operations
	if (key?.includes("../") || key?.includes("..\\")) {
		throw new SecurityError(`Path traversal in S3 key not allowed: ${key}`);
	}
};

/**
 * Validates a skill source against allowed list.
 */
export const validateSkillSource = (
	config: ShotputConfig,
	source: string,
): void => {
	if (
		config.allowedSkillSources &&
		config.allowedSkillSources.length > 0 &&
		!config.allowedSkillSources.includes(source)
	) {
		throw new SecurityError(
			`Remote skill source not allowed: ${source}. Allowed sources: ${config.allowedSkillSources.join(", ")}`,
		);
	}
};
