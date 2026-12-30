import { BlockList, isIP } from "node:net";

/** IPv4 ranges that are not part of the public internet. */
const RESERVED_IPV4: [string, number][] = [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	// A public number, but a service of the host inside Azure.
	["168.63.129.16", 32],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
];

/** Only this IPv6 range is given out for the public internet. */
const GLOBAL_IPV6: [string, number] = ["2000::", 3];

/** Parts of the global range with another use. 2002::/16 carries an IPv4 address. */
const RESERVED_IPV6: [string, number][] = [
	["2001::", 23],
	["2001:db8::", 32],
	["2002::", 16],
	["3fff::", 20],
];

/** Ranges with an IPv4 address in the last 32 bits: IPv4-mapped and NAT64. */
const IPV4_PREFIXES = [
	[0, 0, 0, 0, 0, 0xffff],
	[0x64, 0xff9b, 0, 0, 0, 0],
];

const reserved = new BlockList();
for (const [net, prefix] of RESERVED_IPV4) {
	reserved.addSubnet(net, prefix, "ipv4");
}
const global6 = new BlockList();
global6.addSubnet(...GLOBAL_IPV6, "ipv6");
const reserved6 = new BlockList();
for (const [net, prefix] of RESERVED_IPV6) {
	reserved6.addSubnet(net, prefix, "ipv6");
}

/** The eight groups of an IPv6 address, or undefined with a zone or an error. */
function ipv6Groups(address: string): number[] | undefined {
	if (!URL.canParse(`http://[${address}]/`)) return undefined;
	const text = new URL(`http://[${address}]/`).hostname.slice(1, -1);
	const [head = "", tail] = text.split("::");
	const groupsOf = (part: string): number[] =>
		part === ""
			? []
			: part.split(":").map((group) => Number.parseInt(group, 16));
	const start = groupsOf(head);
	const end = groupsOf(tail ?? "");
	const zeros = Array.from<number>({
		length: Math.max(0, 8 - start.length - end.length),
	}).fill(0);
	return [...start, ...zeros, ...end];
}

/** True only for an IP address that belongs to the public internet. */
export function isPublicAddress(address: string): boolean {
	const family = isIP(address);
	if (family === 4) return !reserved.check(address, "ipv4");
	if (family !== 6) return false;
	const groups = ipv6Groups(address);
	if (groups === undefined) return false;
	const holdsIpv4 = IPV4_PREFIXES.some((prefix) =>
		prefix.every((group, i) => groups[i] === group),
	);
	if (holdsIpv4) {
		const [high = 0, low = 0] = groups.slice(6);
		const ipv4 = [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
		return !reserved.check(ipv4, "ipv4");
	}
	return global6.check(address, "ipv6") && !reserved6.check(address, "ipv6");
}
