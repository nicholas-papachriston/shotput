import type { ShotputConfig } from "../config";
import type {
	SourceContext,
	SourcePlugin,
	SourceResolution,
} from "../sources/plugins";
import type { DbPluginOptions } from "./options";
import { resolveRedis } from "./redis";
import { SQLITE_PREFIX, resolveSqlite } from "./sqlite";

const REDIS_PREFIX = "redis://";

const DEFAULT_ESTIMATE_LENGTH = 1024;

const dbPlugins = new WeakSet<SourcePlugin>();

/** True when the sqlite source is registered. */
export function isSqliteEnabled(config: ShotputConfig): boolean {
	return (config.customSources ?? []).some((plugin) => dbPlugins.has(plugin));
}

/**
 * Create the db SourcePlugin: resolves {{sqlite://path/query:SQL}} and
 * {{redis:///get:key}} / {{redis://host/get:key}} / {{redis:///keys:pattern}}.
 * Pass options to supply Redis connection when the placeholder has no host (redis:///get:key):
 * redisUrl, or redisUsername/redisPassword. If redisPasswordHash is set, the password is
 * verified with Bun.password.verify(password, hash) before connecting.
 */
export function createDbPlugin(options?: DbPluginOptions): SourcePlugin {
	const plugin = dbPlugin(options);
	dbPlugins.add(plugin);
	return plugin;
}

function dbPlugin(options?: DbPluginOptions): SourcePlugin {
	return {
		name: "db",
		canContainTemplates: false,
		matches: (rawPath: string) =>
			rawPath.startsWith(SQLITE_PREFIX) || rawPath.startsWith(REDIS_PREFIX),

		async resolve(ctx: SourceContext): Promise<SourceResolution> {
			const { rawPath, basePath, config, remainingLength } = ctx;
			let content: string;
			if (rawPath.startsWith(SQLITE_PREFIX)) {
				content = resolveSqlite(rawPath, basePath, config);
			} else {
				content = await resolveRedis(rawPath, options);
			}
			const usedLength = Math.min(content.length, remainingLength);
			if (content.length > remainingLength) {
				content = content.slice(0, remainingLength);
			}
			return {
				content,
				remainingLength: remainingLength - usedLength,
			};
		},

		estimateLength: async (
			_rawPath: string,
			_config: ShotputConfig,
		): Promise<number> => {
			return DEFAULT_ESTIMATE_LENGTH;
		},
	};
}

export type { DbPluginOptions } from "./options";
export type { SqliteParsed } from "./sqlite";
export type { RedisParsed, RedisOp } from "./redis";
export {
	parseSqliteUrl,
	validateSqlitePath,
	runSqliteQuery,
	resolveSqlite,
} from "./sqlite";
export { parseRedisUrl, resolveRedis } from "./redis";
