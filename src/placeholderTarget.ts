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

/** An address up to and with the character that ends its host. */
const COMPLETE_HOST = /^[^/\\?#]*:[/\\]+[^/\\?#]+[/\\?#]/;
/** An address up to the place where its host begins. */
const BEFORE_HOST = /^[^/\\?#]*:[/\\]+$/;
/** What can follow a value that is the whole host. */
const AFTER_HOST = /^(?:[/\\?#]|$)/;
/** Text at the start that makes a value before it the scheme. */
const HOST_AFTER_VALUE = /^[^/\\?#]*(?::[/\\]|[/\\]{2})[/\\]*([^/\\?#]*)/;

/**
 * True when a value could end or change a host that the template begins. A
 * value may stand after a complete host, be the whole host, or begin the
 * address when no host follows it.
 */
function changesHost({ parts, inserted }: WrittenPath): boolean {
	const texts = parts.map((part) => part.replace(/[\t\r\n]/g, ""));
	const before = texts[0] ?? "";
	const after = texts.slice(1).join(inserted);
	if (before === "") {
		const host = after.match(HOST_AFTER_VALUE)?.[1] ?? "";
		return host.replaceAll(inserted, "") !== "";
	}
	if (COMPLETE_HOST.test(before)) return false;
	return !(
		BEFORE_HOST.test(before) && AFTER_HOST.test(after.replaceAll(inserted, ""))
	);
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
