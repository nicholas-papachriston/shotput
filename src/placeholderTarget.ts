import type { ShotputConfig } from "./config";
import { type WrittenPath, refusePlaceholder, writtenPath } from "./heldText";
import { TemplateType } from "./types";

const REDIS_PREFIX = "redis://";
const REMOTE_SKILL_PREFIX = "skill:github:";
const REMOTE_SKILL_REPO = /^skill:github:[^/]+\/[^/]+\//;
const S3_BUCKET = /^s3:\/\/[^/]+\//;
const KIND = /^[^\s:/\\]*:/;

const USE_VALUE =
	"Read the data in your own code and pass it as a context value.";

/** The scheme and the host of an address, also with extra slashes. */
const ADDRESS_START = /^([^/\\?#]*:)[/\\]+([^/\\?#]*)/;
/** A value before two slashes can be the scheme. */
const VALUE_AS_SCHEME = /^([^/\\?#]*)[/\\]{2,}([^/\\?#]*)/;

/** True when a value could end or change a host that the template begins. */
function changesHost({ parts, inserted }: WrittenPath): boolean {
	const text = parts.join(inserted).replace(/[\t\r\n]/g, "");
	const start = text.match(ADDRESS_START) ?? text.match(VALUE_AS_SCHEME);
	const [, scheme = "", host = ""] = start ?? [];
	const hasOwnHost = host.replaceAll(inserted, "") !== "";
	return hasOwnHost && `${scheme}${host}`.includes(inserted);
}

/** Why a value may not stand where it does, or undefined. */
function problem(
	type: TemplateType,
	path: string,
	written: WrittenPath,
): string | undefined {
	const before = written.parts[0] ?? "";
	if (type === TemplateType.Http) {
		return changesHost(written)
			? "Nothing can be inserted into the host of a web address. Write the host out in full, with a slash before the value, or use a value for the whole host."
			: undefined;
	}
	const kind = path.match(KIND)?.[0] ?? "";
	if (before === "" || !before.startsWith(kind)) {
		return "A value cannot choose the kind of a placeholder, only a local path or a web address. Write the kind out in the template.";
	}
	if (type === TemplateType.Function) {
		return `Nothing can be inserted into the path of a function. ${USE_VALUE}`;
	}
	if (type === TemplateType.S3) {
		return S3_BUCKET.test(before)
			? undefined
			: "Nothing can be inserted into the bucket of an S3 path. Write the bucket out in full, with a slash before the value.";
	}
	if (type === TemplateType.Skill && path.startsWith(REMOTE_SKILL_PREFIX)) {
		return REMOTE_SKILL_REPO.test(before)
			? undefined
			: "Nothing can be inserted into the repository of a remote skill. Write github:owner/repo/ out in full before the value.";
	}
	if (type === TemplateType.Custom && path.startsWith(REDIS_PREFIX)) {
		return `Nothing can be inserted into a redis placeholder. ${USE_VALUE}`;
	}
	return undefined;
}

const LOCAL_PATHS = new Set([
	TemplateType.File,
	TemplateType.Directory,
	TemplateType.Glob,
	TemplateType.Regex,
]);

/**
 * The kind and the target of a placeholder come from the template or the
 * settings. A value only chooses something inside the target. Fails the run
 * when it does more. `held` is the path with its marks, `path` the real one.
 */
export function checkTarget(
	config: ShotputConfig,
	type: TemplateType,
	held: string,
	path: string,
): void {
	if (LOCAL_PATHS.has(type)) return;
	const written = writtenPath(config, held);
	if (written === undefined) return;
	const message = problem(type, path, written);
	if (message !== undefined) refusePlaceholder(config, message, written);
}
