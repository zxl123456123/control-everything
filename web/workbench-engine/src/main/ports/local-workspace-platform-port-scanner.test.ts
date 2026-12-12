import { afterEach, expect, it, vi } from 'vitest'
import { scanPlatformListeningPorts } from './local-workspace-platform-port-scanner'
import { runPortScanCommand } from './port-scan-command-client'

vi.mock('./port-scan-command-client', () => ({ runPortScanCommand: vi.fn() }))
vi.mock('../windows/windows-process-table', () => ({
  readWindowsProcessTable: vi.fn().mockResolvedValue([])
}))

afterEach(() => vi.restoreAllMocks())

it('collects both Windows TCP listener families and excludes other sockets', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
  vi.mocked(runPortScanCommand).mockResolvedValue({
    stdout: [
      'TCP 127.0.0.1:5173 127.0.0.1:0 LISTENING 101',
      'TCP [::1]:5173 [::]:0 LISTENING 102',
      'TCP 127.0.0.1:63500 127.0.0.1:5173 ESTABLISHED 104',
      'UDP 127.0.0.1:5173 *:* 103'
    ].join('\r\n'),
    spawnMs: 0
  })

  const scan = await scanPlatformListeningPorts({ requireMetadata: true })

  expect(runPortScanCommand).toHaveBeenCalledExactlyOnceWith('netstat', ['-ano'])
  expect(scan.ports).toEqual([
    { host: '127.0.0.1', port: 5173, pid: 101 },
    { host: '::1', port: 5173, pid: 102 }
  ])
})
