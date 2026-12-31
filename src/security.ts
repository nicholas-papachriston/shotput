import { realpath } from "node:fs/promises";
import { isIP } from "node:net";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { ShotputConfig } from "./config";
import { isPublicAddress } from "./publicAddress";

export class SecurityError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SecurityError";
	}
}

const resolvedAllowedPathsCache = new WeakMap<ShotputConfig, string[]>();
const allowedDomainsCache = new WeakMap<ShotputConfig, AllowedDomain[]>();

function getResolvedAllowedPaths(config: ShotputConfig): string[] {
	let resolved = resolvedAllowedPathsCache.get(config);
	if (!resolved) {
		resolved = config.allowedBasePaths.map((p) => resolve(p));
		resolvedAllowedPathsCache.set(config, resolved);
	}
	return resolved;
}

/** One entry of `allowedDomains`: a host, or `.host` for every name below it. */
interface AllowedDomain {
	host: string;
	isSuffix: boolean;
	port?: string;
	path: string;
}

const DOMAIN_ENTRY =
	/^(\.?)([^\s/:?#@[\]\\*]+|\[[0-9a-f:.]+\])(?::(\d{1,5}))?(\/[^\s?#\\]*)?$/i;

/** An entry that cannot be read is an error: an empty list allows every host. */
function parseAllowedDomain(entry: string): AllowedDomain {
	const [, dot, name, port, path = ""] = entry.trim().match(DOMAIN_ENTRY) ?? [];
	if (name === undefined || !URL.canParse(`http://${name}:${port ?? ""}/`)) {
		throw new SecurityError(
			`Invalid entry in allowedDomains: "${entry}". Write a host, ".host" for all names below it, and if needed a port or a path.`,
		);
	}
	return {
		host: withoutLastDot(new URL(`http://${name}/`).hostname),
		isSuffix: dot === ".",
		port: port === undefined ? undefined : String(Number(port)),
		path: new URL(`http://host${path}`).pathname.replace(/\/+$/, ""),
	};
}

function getAllowedDomains(config: ShotputConfig): AllowedDomain[] {
	let domains = allowedDomainsCache.get(config);
	if (!domains) {
		domains = config.allowedDomains.map(parseAllowedDomain);
		allowedDomainsCache.set(config, domains);
	}
	return domains;
}

function withoutLastDot(host: string): string {
	return host.replace(/\.$/, "");
}

const DEFAULT_PORTS: Record<string, string> = {
	"http:": "80",
	"https:": "443",
};

/** A server can read these as a slash, and so leave the path that was checked. */
export function hasCodedSlash(url: URL): boolean {
	return /%2f|%5c/i.test(url.pathname);
}

function isInDomain(url: URL, domain: AllowedDomain): boolean {
	const host = withoutLastDot(url.hostname);
	const isHost = domain.isSuffix
		? host.endsWith(`.${domain.host}`)
		: host === domain.host;
	const isPort =
		domain.port === undefined
			? url.port === ""
			: (url.port || DEFAULT_PORTS[url.protocol]) === domain.port;
	if (!isHost || !isPort) return false;
	if (domain.path === "") return true;
	if (hasCodedSlash(url)) return false;
	return `${url.pathname}/`.startsWith(`${domain.path}/`);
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
		isWithinDir(resolvedPath, allowedPath),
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

/** True for the folder itself and for everything below it. */
export function isWithinDir(target: string, dir: string): boolean {
	if (target === dir) return true;
	const prefix = dir.endsWith(sep) ? dir : `${dir}${sep}`;
	return target.startsWith(prefix);
}

/**
 * Keeps a named file inside the folder for its kind, for example a command
 * inside `commandsDir`.
 */
export function validateInFolder(
	filePath: string,
	folder: string,
	name: string,
): void {
	if (!isWithinDir(resolve(filePath), resolve(folder))) {
		throw new SecurityError(`${name} is outside its folder`);
	}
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

/** A name is only known to be private when it is localhost; the rest needs a look-up. */
function isPrivateHost(hostname: string): boolean {
	const host = hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
	if (host === "localhost" || host.endsWith(".localhost")) return true;
	return isIP(host) !== 0 && !isPublicAddress(host);
}

/**
 * Validates a URL against allowed domains and security policies. `safeFetch`
 * also checks the addresses that the name of the host leads to.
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
		if (isPrivateHost(hostname)) {
			throw new SecurityError(
				`Access to private networks is not allowed: ${hostname}`,
			);
		}

		// Check against allowed domains if specified
		if (config.allowedDomains.length > 0) {
			const isAllowed = getAllowedDomains(config).some((domain) =>
				isInDomain(parsedUrl, domain),
			);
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
			isWithinDir(resolvedPath, resolve(allowedPath)),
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
	if (!/^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/.test(source)) {
		throw new SecurityError(
			`Invalid remote skill source: ${source}. Expected owner/repo`,
		);
	}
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
