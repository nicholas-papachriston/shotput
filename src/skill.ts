import { join } from "node:path";
import { Glob } from "bun";
import type { ShotputConfig } from "./config";
import { processContent } from "./content";
import { handlerErrorResult } from "./handlerResult";
import { getLogger } from "./logger";
import {
	hasCodedSlash,
	SecurityError,
	validateInFolder,
	validatePath,
	validateSkillSource,
} from "./security";
import { recordTemplate } from "./heldText";
import { safeFetch } from "./webRequest";
import { parseYaml } from "./yaml";

const log = getLogger("skill");

export const SKILL_TEMPLATE = "skill:";
const REMOTE_SKILL_PREFIX = "github:";
const SKILL_HOST = "https://raw.githubusercontent.com";

/** A remote skill is data: placeholders in it stay text. */
export function isRemoteSkill(path: string): boolean {
	return path.startsWith(`${SKILL_TEMPLATE}${REMOTE_SKILL_PREFIX}`);
}

interface SkillFrontmatter {
	name: string;
	description: string;
	license?: string;
}

interface SkillContent {
	frontmatter: SkillFrontmatter;
	instructions: string;
}

/**
 * Parse SKILL.md content to extract frontmatter and instructions using Bun.YAML.parse.
 */
const parseSkillMd = (content: string): SkillContent => {
	const frontmatterMatch = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
	if (!frontmatterMatch) {
		throw new Error("Invalid SKILL.md format - missing frontmatter");
	}

	const yamlContent = frontmatterMatch[1];
	const instructions = frontmatterMatch[2].trim();

	let parsed: unknown;
	try {
		parsed = parseYaml(yamlContent);
	} catch (e) {
		throw new Error(
			`Invalid SKILL.md frontmatter - YAML parse error: ${e instanceof Error ? e.message : String(e)}`,
		);
	}
	if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("Invalid SKILL.md frontmatter - not an object");
	}
	const obj = parsed as Record<string, unknown>;
	const name =
		typeof obj["name"] === "string" ? (obj["name"] as string).trim() : "";
	const description =
		typeof obj["description"] === "string"
			? (obj["description"] as string).trim()
			: "";
	if (!name || !description) {
		throw new Error(
			"Invalid SKILL.md frontmatter - missing name or description",
		);
	}
	const license =
		typeof obj["license"] === "string"
			? (obj["license"] as string).trim()
			: undefined;

	return {
		frontmatter: { name, description, license },
		instructions,
	};
};

/**
 * Load skill content from a local directory
 */
const loadLocalSkill = async (
	config: ShotputConfig,
	skillName: string,
	includeReferences: boolean,
): Promise<string> => {
	const skillsDir = config.skillsDir || "./skills";
	const skillDir = join(skillsDir, skillName);
	const skillFile = join(skillDir, "SKILL.md");

	validateInFolder(skillFile, skillsDir, `Skill ${skillName}`);
	const validatedPath = validatePath(config, skillFile);

	const file = Bun.file(validatedPath);
	const exists = await file.exists();
	if (!exists) {
		throw new Error(`Skill not found: ${skillName}`);
	}

	const content = await file.text();
	const parsed = parseSkillMd(content);

	// Format the skill content
	let formattedSkill = recordTemplate(
		config,
		`## Skill: ${parsed.frontmatter.name}

**Description:** ${parsed.frontmatter.description}

${parsed.instructions}`,
	);

	// Optionally include reference files
	if (includeReferences) {
		const referenceDir = join(skillDir, "reference");
		try {
			const refDirValidated = validatePath(config, referenceDir);

			// Check if reference directory exists
			const glob = new Glob("*.md");
			let referenceContent = "";

			for await (const refFile of glob.scan({
				cwd: refDirValidated,
				onlyFiles: true,
			})) {
				const refPath = join(refDirValidated, refFile);
				const refContent = await Bun.file(refPath).text();
				referenceContent += `\n\n### Reference: ${refFile}\n\n${recordTemplate(config, refContent)}`;
			}

			if (referenceContent) {
				formattedSkill += `\n\n## Skill References\n${referenceContent}`;
			}
		} catch (error) {
			// Reference directory doesn't exist or can't be read, skip silently
			log.info(`No reference files found for skill: ${skillName}`);
		}
	}

	return formattedSkill;
};

/**
 * Load skill content from a remote GitHub repository
 */
const loadRemoteSkill = async (
	config: ShotputConfig,
	repoPath: string,
	skillName: string,
	includeReferences: boolean,
): Promise<string> => {
	if (!config.allowRemoteSkills) {
		throw new SecurityError(
			"Remote skill loading is disabled. Set allowRemoteSkills: true to enable.",
		);
	}

	// Validate against allowed skill sources
	validateSkillSource(config, repoPath);

	// These can stand for a path separator, or end the path.
	if (/[%\\?#]/.test(skillName)) {
		throw new SecurityError(`Invalid remote skill name: ${skillName}`);
	}

	const root = `${SKILL_HOST}/${repoPath}/main/skills/`;
	const baseUrl = `${root}${skillName}`;
	const load = (url: string): Promise<Response> =>
		safeFetch(config, url, {
			headers: { Accept: "text/plain" },
			signal: AbortSignal.timeout(config.httpTimeout),
			check: (target) => {
				const isBelow = `${target.origin}${target.pathname}`.startsWith(root);
				if (!isBelow || hasCodedSlash(target)) {
					throw new SecurityError(
						`Remote skill is outside its repository: ${skillName}`,
					);
				}
			},
		});
	const skillUrl = `${baseUrl}/SKILL.md`;

	log.info(`Fetching remote skill from: ${skillUrl}`);

	const response = await load(skillUrl);

	if (!response.ok) {
		throw new Error(
			`Failed to fetch skill from ${skillUrl}: ${response.status} ${response.statusText}`,
		);
	}

	const content = await response.text();
	const parsed = parseSkillMd(content);

	// Format the skill content
	let formattedSkill = `## Skill: ${parsed.frontmatter.name}

**Description:** ${parsed.frontmatter.description}

${parsed.instructions}`;

	// Optionally include reference files (for remote skills, we need to fetch them individually)
	if (includeReferences) {
		// Try to fetch common reference files
		const commonReferences = [
			"mcp_best_practices.md",
			"python_mcp_server.md",
			"node_mcp_server.md",
			"evaluation.md",
		];

		let referenceContent = "";

		for (const refFile of commonReferences) {
			try {
				const refResponse = await load(`${baseUrl}/reference/${refFile}`);

				if (refResponse.ok) {
					const refContent = await refResponse.text();
					referenceContent += `\n\n### Reference: ${refFile}\n\n${refContent}`;
				}
			} catch {
				// Reference file doesn't exist, skip silently
			}
		}

		if (referenceContent) {
			formattedSkill += `\n\n## Skill References\n${referenceContent}`;
		}
	}

	return formattedSkill;
};

/**
 * Parse skill path to extract components
 * Formats:
 *   - "skill-name" -> local skill
 *   - "github:owner/repo/skill-name" -> remote GitHub skill
 *   - "skill-name:full" -> local skill with references
 *   - "github:owner/repo/skill-name:full" -> remote skill with references
 */
const parseSkillPath = (
	path: string,
): {
	isRemote: boolean;
	repoPath?: string;
	skillName: string;
	includeReferences: boolean;
} => {
	// Check for :full suffix
	const includeReferences = path.endsWith(":full");
	const cleanPath = includeReferences ? path.slice(0, -5) : path;

	// Check for github: prefix
	if (cleanPath.startsWith(REMOTE_SKILL_PREFIX)) {
		const githubPath = cleanPath.slice(REMOTE_SKILL_PREFIX.length);
		const parts = githubPath.split("/");

		if (parts.length < 3) {
			throw new Error(
				`Invalid GitHub skill path: ${path}. Expected format: github:owner/repo/skill-name`,
			);
		}

		const repoPath = `${parts[0]}/${parts[1]}`;
		const skillName = parts.slice(2).join("/");

		return {
			isRemote: true,
			repoPath,
			skillName,
			includeReferences,
		};
	}

	// Local skill
	return {
		isRemote: false,
		skillName: cleanPath,
		includeReferences,
	};
};

/**
 * Handle skill template type
 * Loads and processes Anthropic Skills from local or remote sources
 */
export const handleSkill = async (
	config: ShotputConfig,
	result: string,
	path: string,
	match: string,
	remainingLength: number,
): Promise<{
	operationResults: string;
	combinedRemainingCount: number;
	replacement?: string;
}> => {
	// Extract skill path from the full path (remove "skill:" prefix if present)
	const skillPath = path.startsWith(SKILL_TEMPLATE)
		? path.slice(SKILL_TEMPLATE.length)
		: path;

	log.info(`Loading skill: ${skillPath}`);

	try {
		const { isRemote, repoPath, skillName, includeReferences } =
			parseSkillPath(skillPath);

		let skillContent: string;

		if (isRemote && repoPath) {
			skillContent = await loadRemoteSkill(
				config,
				repoPath,
				skillName,
				includeReferences,
			);
		} else {
			skillContent = await loadLocalSkill(config, skillName, includeReferences);
		}

		const processed = await processContent(
			skillContent,
			remainingLength,
			config,
		);

		if (processed.truncated) {
			log.warn(`Skill content truncated for ${skillPath} due to length limit`);
		}

		return {
			operationResults: result.replace(match, () => processed.content),
			combinedRemainingCount: processed.remainingLength,
			replacement: processed.content,
		};
	} catch (error) {
		if (error instanceof SecurityError) {
			log.error(`Security error loading skill ${skillPath}: ${error.message}`);
		} else {
			log.error(`Failed to load skill ${skillPath}: ${error}`);
		}
		return handlerErrorResult(config, result, match, remainingLength, error, {
			message: `[Error loading skill: ${skillPath}]`,
		});
	}
};
