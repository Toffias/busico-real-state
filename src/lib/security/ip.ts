/**
 * Utilidades de direcciones IP: lectura detrás del proxy, agrupamiento de IPv6 por /64,
 * direcciones locales y rangos exentos. Sin dependencias, para poder usarlas en `proxy.ts`.
 */

export interface ParsedIp {
  version: 4 | 6;
  value: bigint;
}

function parseIpv4(text: string): bigint | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = (value << 8n) | BigInt(octet);
  }
  return value;
}

function parseIpv6(text: string): bigint | null {
  let input = text;
  // Cola IPv4 embebida (ej. ::ffff:192.0.2.1).
  const lastColon = input.lastIndexOf(':');
  const tail = input.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4(tail);
    if (v4 === null) return null;
    const hi = Number(v4 >> 16n).toString(16);
    const lo = Number(v4 & 0xffffn).toString(16);
    input = `${input.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = input.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;

  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    value = (value << 16n) | BigInt(Number.parseInt(group, 16));
  }
  return value;
}

/** Interpreta una IP, quitando corchetes, zona (`%eth0`) y puerto de IPv4. IPv4 mapeada en IPv6 vuelve como IPv4. */
export function parseIp(raw: string | null | undefined): ParsedIp | null {
  if (!raw) return null;
  let text = raw.trim().toLowerCase();
  if (!text) return null;

  const bracketed = text.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracketed) text = bracketed[1];
  else if (/^[\d.]+:\d+$/.test(text)) text = text.slice(0, text.lastIndexOf(':'));
  text = text.replace(/%.*$/, '');

  if (!text.includes(':')) {
    const v4 = parseIpv4(text);
    return v4 === null ? null : { version: 4, value: v4 };
  }

  const v6 = parseIpv6(text);
  if (v6 === null) return null;
  if (v6 >> 32n === 0xffffn) return { version: 4, value: v6 & 0xffffffffn };
  return { version: 6, value: v6 };
}

function formatIpv4(value: bigint): string {
  return [24n, 16n, 8n, 0n].map((shift) => Number((value >> shift) & 0xffn)).join('.');
}

/**
 * Clave con la que se cuentan los pedidos: la IPv4 tal cual, o el prefijo /64 de una IPv6
 * (un mismo cliente suele tener todo un /64 y podría rotar direcciones dentro de él).
 */
export function ipKey(ip: ParsedIp): string {
  if (ip.version === 4) return formatIpv4(ip.value);
  const prefix = ip.value >> 64n;
  const groups = [48n, 32n, 16n, 0n].map((shift) => Number((prefix >> shift) & 0xffffn).toString(16));
  return `${groups.join(':')}::/64`;
}

/** Loopback y "sin especificar": tráfico local, siempre exento. */
export function isLocalIp(ip: ParsedIp): boolean {
  if (ip.version === 4) return ip.value >> 24n === 127n || ip.value === 0n;
  return ip.value === 1n || ip.value === 0n;
}

interface Cidr {
  version: 4 | 6;
  network: bigint;
  bits: number;
}

function parseCidr(entry: string): Cidr | null {
  const [address, prefix] = entry.split('/');
  const ip = parseIp(address);
  if (!ip) return null;
  const width = ip.version === 4 ? 32 : 128;
  const bits = prefix === undefined ? width : Number(prefix);
  if (!Number.isInteger(bits) || bits < 0 || bits > width) return null;
  const shift = BigInt(width - bits);
  return { version: ip.version, network: (ip.value >> shift) << shift, bits };
}

/** Lista de IPs / rangos CIDR exentos, ya interpretada. Las entradas inválidas se ignoran. */
export function compileExemptList(entries: string[]): Cidr[] {
  return entries.map(parseCidr).filter((cidr): cidr is Cidr => cidr !== null);
}

export function isExemptIp(ip: ParsedIp, exempt: Cidr[]): boolean {
  if (isLocalIp(ip)) return true;
  const width = ip.version === 4 ? 32 : 128;
  return exempt.some((cidr) => {
    if (cidr.version !== ip.version) return false;
    const shift = BigInt(width - cidr.bits);
    return (ip.value >> shift) << shift === cidr.network;
  });
}

/**
 * IP del cliente. Con proxy de confianza se toma `X-Forwarded-For` contando `hops` entradas
 * desde la derecha: nginx agrega la dirección real al final, y lo que mande el cliente queda
 * a la izquierda, donde no se lee. Sin proxy (o sin el header) no hay IP de cliente: `null`.
 */
export function clientIpFromHeaders(
  headers: Pick<Headers, 'get'>,
  options: { trustProxy: boolean; proxyHops: number },
): ParsedIp | null {
  if (!options.trustProxy) return null;
  const forwarded = headers.get('x-forwarded-for');
  if (forwarded) {
    const chain = forwarded
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    const candidate = chain[chain.length - options.proxyHops];
    if (candidate) return parseIp(candidate);
    return null;
  }
  return parseIp(headers.get('x-real-ip'));
}
