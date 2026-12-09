/** The facts of a Pod that are of how it is reached: its addresses and the settings of its names and its resolver. The rest of what a Pod says of itself is the Details'. */
export const NETWORK_FACTS: ReadonlySet<string> = new Set(['podIPs', 'hostIPs', 'serviceLinks', 'dnsPolicy', 'nameservers', 'searches', 'resolverOptions', 'hostAliases', 'hostname', 'subdomain', 'fqdn', 'hostnameOverride']);
