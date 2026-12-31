import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { ShotputConfig } from "./config";
import { isPublicAddress } from "./publicAddress";
import { SecurityError, validateUrl } from "./security";

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type HostLookup = (
	hostname: string,
) => Promise<Array<{ address: string }>>;

const systemLookup: HostLookup = (hostname) => lookup(hostname, { all: true });
let hostLookup = systemLookup;

export function setHostLookupForTests(lookupFn: HostLookup | null): void {
	hostLookup = lookupFn ?? systemLookup;
}

export interface WebRequest {
	method?: "GET" | "HEAD";
	headers?: Record<string, string>;
	/** Ends the look-up, the connection, all redirects and the read of the body. */
	signal?: AbortSignal;
	/** The rule for the first address and each redirect. Default: `validateUrl`. */
	check?: (url: URL) => void;
}

function hostOf(url: URL): string {
	return url.hostname.replace(/^\[|\]$/g, "");
}

/** The system look-up cannot be stopped, so the signal only ends the wait. */
async function untilAborted<T>(
	work: Promise<T>,
	signal: AbortSignal | undefined,
): Promise<T> {
	if (signal === undefined) return work;
	const { promise, reject } = Promise.withResolvers<never>();
	const onAbort = () => reject(signal.reason);
	signal.addEventListener("abort", onAbort, { once: true });
	if (signal.aborted) onAbort();
	try {
		return await Promise.race([work, promise]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

/** All addresses of the host, IPv4 first. Each of them must be public. */
async function publicAddresses(
	url: URL,
	signal: AbortSignal | undefined,
): Promise<string[]> {
	const host = hostOf(url);
	const addresses =
		isIP(host) === 0
			? (await untilAborted(hostLookup(host), signal)).map(
					({ address }) => address,
				)
			: [host];
	if (addresses.length === 0) throw new Error(`No address for ${host}`);
	if (!addresses.every(isPublicAddress)) {
		throw new SecurityError(
			`Access to private networks is not allowed: ${host}`,
		);
	}
	return addresses.sort((a, b) => isIP(a) - isIP(b));
}

/**
 * Send one request to this address. The server sees the name of the URL, and
 * its certificate must be for that name. Each request has a connection of its
 * own, so no other name and no other login ever uses it.
 */
export function requestAddress(
	url: URL,
	address: string,
	init: BunFetchRequestInit = {},
): Promise<Response> {
	const target = new URL(url);
	target.hostname = isIP(address) === 6 ? `[${address}]` : address;
	const headers = new Headers(init.headers);
	headers.set("Host", url.host);
	const host = hostOf(url);
	const tls =
		url.protocol === "https:" && isIP(host) === 0
			? { ...init.tls, serverName: host.replace(/\.$/, "") }
			: init.tls;
	return fetch(target.href, {
		...init,
		headers,
		tls,
		keepalive: false,
		redirect: "manual",
	});
}

/** The next address is tried only when there was no answer from this one. */
async function requestAny(
	url: URL,
	addresses: string[],
	init: BunFetchRequestInit,
): Promise<Response> {
	let failure: unknown;
	for (const address of addresses) {
		try {
			return await requestAddress(url, address, init);
		} catch (error) {
			if (init.signal?.aborted) throw error;
			failure = error;
		}
	}
	throw failure;
}

/**
 * The only way to the web for all sources. The first address and each redirect
 * must pass the check, every address of the host must be public, and the
 * request goes to one of the addresses that were checked.
 */
export async function safeFetch(
	config: ShotputConfig,
	address: string,
	request: WebRequest = {},
): Promise<Response> {
	const { method, signal } = request;
	const check = request.check ?? ((url) => validateUrl(config, url.href));
	let headers = request.headers ?? {};
	let url = new URL(address);
	for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
		check(url);
		const addresses = await publicAddresses(url, signal);
		const response = await requestAny(url, addresses, {
			method,
			headers,
			signal,
		});
		const location = REDIRECT_STATUSES.has(response.status)
			? response.headers.get("location")
			: null;
		if (location === null) return response;
		await response.body?.cancel();
		const next = new URL(location, url);
		// Other headers can be meant for the first server only.
		if (next.origin !== url.origin) {
			const accept = new Headers(headers).get("accept");
			headers = accept === null ? {} : { accept };
		}
		url = next;
	}
	throw new Error(`More than ${MAX_REDIRECTS} redirects for ${address}`);
}
