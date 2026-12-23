import { BlockList, isIP } from "node:net";

/** Parse the entries of a setting: addresses or CIDR ranges. Throws on anything else. */
export function addressList(setting: string, entries: readonly string[]): BlockList {
  const list = new BlockList();
  for (const entry of entries) {
    const [address = "", bits, ...rest] = entry.split("/");
    const version = isIP(address);
    const prefix = bits === undefined ? undefined : Number(bits);
    if (
      !version ||
      rest.length > 0 ||
      (prefix !== undefined && (!/^\d+$/.test(bits ?? "") || prefix < 1 || prefix > (version === 4 ? 32 : 128)))
    ) {
      throw new Error(`${setting}: ${entry} is not an IP address or CIDR range`);
    }
    const family = version === 4 ? "ipv4" : "ipv6";
    if (prefix === undefined) list.addAddress(address, family);
    else list.addSubnet(address, prefix, family);
  }
  return list;
}
