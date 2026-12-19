import test from 'node:test'
import assert from 'node:assert/strict'
import { LanGuard, macFromArpOutput, matchingLocalIp } from '../lib/lan-guard.js'

const interfaces = {
  eth0: [{ address: '192.0.2.109', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
  tailscale0: [{ address: '198.51.100.84', netmask: '255.255.255.255', family: 'IPv4', internal: false }],
}

function makeGuard(overrides = {}) {
  return new LanGuard({
    getToken: async () => ({ xiaomiio: 'fake-token' }),
    createMiio: () => ({
      deviceList: async () => [{
        did: '900000001',
        localip: '192.0.2.101',
        mac: '02-00-5E-10-00-01',
      }],
    }),
    interfaces: () => interfaces,
    ping: async () => true,
    resolveMac: async () => '02:00:5e:10:00:01',
    cacheMs: 10000,
    logger: { warn() {} },
    ...overrides,
  })
}

test('局域网判断：同网段 IPv4 才通过，公网/其它网段/VPN 地址不通过', () => {
  assert.equal(matchingLocalIp('192.0.2.101', interfaces)?.address, '192.0.2.109')
  assert.equal(matchingLocalIp('192.0.3.101', interfaces), null)
  assert.equal(matchingLocalIp('8.8.8.8', interfaces), null)
  assert.equal(matchingLocalIp('198.51.100.84', interfaces)?.address, '198.51.100.84')
})

test('ARP 输出解析：Windows 的短横线 MAC 与冒号 MAC 都可归一化', () => {
  const text = '\n接口: 192.0.2.109 --- 0x9\n  192.0.2.101        02-00-5e-10-00-01     dynamic\n'
  assert.equal(macFromArpOutput(text, '192.0.2.101'), '02005e100001')
  assert.equal(macFromArpOutput('192.0.2.101 02:00:5e:10:00:02', '192.0.2.101'), '02005e100002')
})

test('本机局域网音箱：同网段 + ICMP 可达 + ARP MAC 与云端一致才通过', async () => {
  const guard = makeGuard()
  const out = await guard.check('900000001')
  assert.equal(out.ok, true)
  assert.equal(out.ip, '192.0.2.101')
  assert.equal(out.interface, '192.0.2.109')
  assert.equal(guard.snapshot().knownDevices, 1)
})

test('局域网安检失败：异网段、不可达、MAC 不一致都按拒绝处理', async () => {
  const offSubnet = makeGuard({
    createMiio: () => ({ deviceList: async () => [{ did: '1', localip: '10.0.0.8', mac: 'AA-BB-CC-DD-EE-FF' }] }),
  })
  assert.equal((await offSubnet.check('1')).ok, false)
  assert.match(offSubnet.snapshot().lastBlocked.reason, /不在本机/)

  const unreachable = makeGuard({ ping: async () => false })
  assert.equal((await unreachable.check('900000001')).ok, false)
  assert.match(unreachable.snapshot().lastBlocked.reason, /不可达/)

  const wrongMac = makeGuard({ resolveMac: async () => '00:11:22:33:44:55' })
  assert.equal((await wrongMac.check('900000001')).ok, false)
  assert.match(wrongMac.snapshot().lastBlocked.reason, /MAC/)
})

test('没有 token 或不认识音箱时也拒绝', async () => {
  const notLoggedIn = makeGuard({ getToken: async () => null })
  assert.equal((await notLoggedIn.check('900000001')).ok, false)
  const guard = makeGuard()
  assert.equal((await guard.check('unknown-did')).ok, false)
})
