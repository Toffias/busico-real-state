import { describe, expect, it } from 'vitest';

import { clientIpFromHeaders, compileExemptList, ipKey, isExemptIp, isLocalIp, parseIp } from '@/lib/security/ip';

const headers = (values: Record<string, string>) => new Headers(values);
const key = (raw: string) => {
  const ip = parseIp(raw);
  if (!ip) throw new Error(`IP inválida: ${raw}`);
  return ipKey(ip);
};

describe('parseIp / ipKey', () => {
  it('deja IPv4 tal cual', () => {
    expect(key('203.0.113.7')).toBe('203.0.113.7');
    expect(key('203.0.113.7:51234')).toBe('203.0.113.7');
  });

  it('agrupa IPv6 por /64', () => {
    expect(key('2001:db8:abcd:12::1')).toBe('2001:db8:abcd:12::/64');
    expect(key('2001:db8:abcd:12:ffff:ffff:ffff:ffff')).toBe('2001:db8:abcd:12::/64');
    expect(key('[2001:db8:abcd:12::99]:443')).toBe('2001:db8:abcd:12::/64');
    expect(key('2001:db8:abcd:13::1')).not.toBe(key('2001:db8:abcd:12::1'));
  });

  it('trata IPv4 mapeada en IPv6 como IPv4', () => {
    expect(key('::ffff:198.51.100.4')).toBe('198.51.100.4');
  });

  it('rechaza basura', () => {
    expect(parseIp('nope')).toBeNull();
    expect(parseIp('300.1.1.1')).toBeNull();
    expect(parseIp('1::2::3')).toBeNull();
    expect(parseIp('')).toBeNull();
  });
});

describe('direcciones locales y exentas', () => {
  it('loopback siempre es local', () => {
    expect(isLocalIp(parseIp('127.0.0.1')!)).toBe(true);
    expect(isLocalIp(parseIp('127.8.9.10')!)).toBe(true);
    expect(isLocalIp(parseIp('::1')!)).toBe(true);
    expect(isLocalIp(parseIp('::ffff:127.0.0.1')!)).toBe(true);
    expect(isLocalIp(parseIp('10.0.0.1')!)).toBe(false);
  });

  it('acepta IPs sueltas y rangos CIDR', () => {
    const exempt = compileExemptList(['198.51.100.10', '192.0.2.0/24', '2001:db8:1::/48', 'basura']);
    expect(isExemptIp(parseIp('198.51.100.10')!, exempt)).toBe(true);
    expect(isExemptIp(parseIp('198.51.100.11')!, exempt)).toBe(false);
    expect(isExemptIp(parseIp('192.0.2.200')!, exempt)).toBe(true);
    expect(isExemptIp(parseIp('2001:db8:1:5::1')!, exempt)).toBe(true);
    expect(isExemptIp(parseIp('2001:db8:2::1')!, exempt)).toBe(false);
    expect(isExemptIp(parseIp('127.0.0.1')!, [])).toBe(true);
  });
});

describe('clientIpFromHeaders', () => {
  const trusted = { trustProxy: true, proxyHops: 1 };

  it('toma la entrada que agregó el proxy (la de la derecha), no lo que manda el cliente', () => {
    const ip = clientIpFromHeaders(headers({ 'x-forwarded-for': '1.1.1.1, 203.0.113.9' }), trusted);
    expect(ip && ipKey(ip)).toBe('203.0.113.9');
  });

  it('respeta la cantidad de proxies', () => {
    const ip = clientIpFromHeaders(
      headers({ 'x-forwarded-for': '1.1.1.1, 203.0.113.9, 10.0.0.2' }),
      { trustProxy: true, proxyHops: 2 },
    );
    expect(ip && ipKey(ip)).toBe('203.0.113.9');
  });

  it('usa X-Real-IP si no hay X-Forwarded-For', () => {
    const ip = clientIpFromHeaders(headers({ 'x-real-ip': '203.0.113.5' }), trusted);
    expect(ip && ipKey(ip)).toBe('203.0.113.5');
  });

  it('sin proxy de confianza no lee los headers', () => {
    expect(clientIpFromHeaders(headers({ 'x-forwarded-for': '203.0.113.9' }), { trustProxy: false, proxyHops: 1 })).toBeNull();
  });
});
